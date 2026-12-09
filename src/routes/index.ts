import {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  FastifyServerOptions,
} from "fastify";
import cors from "@fastify/cors";
import { createPimlicoBundlerClient } from "permissionless/clients/pimlico";
import { Address, getContract, http } from "viem";
import { getDeployerWalletClient, getChain, getTrustedSignerWalletClient, getRPCUrl, getBundlerUrl, getRPCUrlEnvVar, getBundlerUrlEnvVar, getPaymasterProxyAddress, isChainSupported, getEntryPointAddress } from "../helpers/utils";
import { abi as SBC_PAYMASTER_V07_ABI } from "../../contracts/abi/SignatureVerifyingPaymasterV07.json";
import { createSbcRpcHandler, jsonRpcId } from "../relay";
import { ValidationErrors } from "../helpers/schema";
import * as Sentry from "@sentry/node";
import { createHash, timingSafeEqual } from "node:crypto";
import { EntryPoint } from "permissionless/types/entrypoint";

interface IQueryString {
  name: string;
}

interface CustomRouteGenericQuery {
  Querystring: IQueryString;
}

interface IParams {
  chain: string;
}

interface CustomRouteGenericParam {
  Params: IParams;
}

type SupportedChain = "base" | "baseSepolia" | "radiusTestnet" | "radius";

const SUPPORTED_CHAINS: SupportedChain[] = ["base", "baseSepolia", "radiusTestnet", "radius"];

// Centralized per-chain paymaster address configuration, validated at startup.
// getPaymasterProxyAddress is the single source of truth shared with the admin
// tasks, and throws a precise error for a missing or malformed address.
const PAYMASTER_ADDRESSES: Record<SupportedChain, Address> = (() => {
  try {
    return Object.fromEntries(
      SUPPORTED_CHAINS.map((chain) => [chain, getPaymasterProxyAddress(chain)])
    ) as Record<SupportedChain, Address>;
  } catch (error) {
    Sentry.captureException(error);
    throw error;
  }
})();

// Validate env configuration (fail fast with precise messages)
(() => {
  if (!process.env.PAYMASTER_SHARED_SECRET) {
    const error = new Error("Missing environment variables: PAYMASTER_SHARED_SECRET");
    Sentry.captureException(error);
    throw error;
  }

  // Validate every chain's RPC and bundler URL here rather than on first request,
  // so a misconfigured deployment fails to start instead of serving 500s to users.
  const missingUrls = SUPPORTED_CHAINS.flatMap((chain) => [
    ...(getRPCUrl(chain) ? [] : [getRPCUrlEnvVar(chain)]),
    ...(getBundlerUrl(chain) ? [] : [getBundlerUrlEnvVar(chain)]),
  ]);
  if (missingUrls.length) {
    const error = new Error(`Missing environment variables: ${missingUrls.join(", ")}`);
    Sentry.captureException(error);
    throw error;
  }
})();

// Cache of per-chain RPC handlers to avoid re-initialization per request
const handlerCache: Record<string, Promise<ReturnType<typeof createSbcRpcHandler>>> = {};

const setupHandler = async (chain: string) => {  
  const rpcUrl = getRPCUrl(chain);
  if (!rpcUrl) {
    const error = new Error(`RPC_URL for chain (${chain}) is not set`);
    Sentry.captureException(error);
    throw error;
  }
  
  const bundlerUrl = getBundlerUrl(chain);
  if (!bundlerUrl) {
    const error = new Error(`BUNDLER_URL for chain (${chain}) is not set`);
    Sentry.captureException(error);
    throw error;
  }
  
  try {
    const walletClient = getDeployerWalletClient(chain);
    
    if (!walletClient) {
      const error = new Error("Failed to initialize deployer wallet client");
      Sentry.captureException(error);
      throw error;
    }
    
    const owner = walletClient.account.address;
    console.log(`Deployer/Owner address: ${owner}`);

    const trustedSignerWalletClient = getTrustedSignerWalletClient(chain);
    
    if (!trustedSignerWalletClient) {
      const error = new Error("Failed to initialize trusted signer wallet client");
      Sentry.captureException(error);
      throw error;
    }
    
    const trustedSigner = trustedSignerWalletClient.account.address;
    console.log(`Trusted signer address: ${trustedSigner}`);

    // Centralized lookup for paymaster address
    const supportedChain = chain as SupportedChain;
    const paymasterAddress = PAYMASTER_ADDRESSES[supportedChain];
    if (!paymasterAddress) {
      const error = new Error(`Chain (${chain}) is not supported`);
      Sentry.captureException(error);
      throw error;
    }

    const paymasterContract = getContract({
      address: paymasterAddress,
      abi: SBC_PAYMASTER_V07_ABI,
      client: walletClient,
    });

    let version;
    try {
      version = await paymasterContract.read.VERSION();
    } catch (error) {
      const errorMessage = `Paymaster is not deployed for chain (${chain})`;
      Sentry.captureMessage(errorMessage, "error");
      throw new Error(errorMessage);
    }

    const entryPointAddress = getEntryPointAddress(chain);
    const altoBundlerV07 = createPimlicoBundlerClient({
      chain: getChain(chain),
      transport: http(bundlerUrl),
      entryPoint: entryPointAddress as EntryPoint,
    });

    const rpcHandler = createSbcRpcHandler(
      altoBundlerV07,
      paymasterContract,
      trustedSignerWalletClient
    );
    
    console.log(`Paymaster v${version} ready for chain (${chain})`);
    return rpcHandler;
  } catch (error) {
    console.error(`Error setting up paymaster system for chain (${chain}):`, error);
    Sentry.captureException(error);
    throw error;
  }
};

// Public accessor with memoization (cached handlers).
// Only successful setups are cached: a failed one evicts itself so a transient
// RPC or network problem doesn't brick the chain until the service is redeployed.
const getRpcHandler = (chain: string) => {
  if (!handlerCache[chain]) {
    handlerCache[chain] = setupHandler(chain).catch((error) => {
      delete handlerCache[chain];
      throw error;
    });
  }
  return handlerCache[chain];
};

const SHARED_SECRET_HEADER = "x-paymaster-secret";

/**
 * Fixed message for a Fastify content-type parser failure, or null when the
 * error is not one of those. The parser's own message echoes the caller's
 * Content-Type, including a multipart boundary, so it must not be returned
 * or sent to Sentry.
 */
export const clientParseErrorMessage = (error: { code?: string; statusCode?: number; name?: string }): string | null => {
  switch (error.code) {
    case "FST_ERR_CTP_INVALID_MEDIA_TYPE":
      return "Content-Type must be application/json";
    case "FST_ERR_CTP_BODY_TOO_LARGE":
      return "Request body is too large";
    case "FST_ERR_CTP_INVALID_CONTENT_LENGTH":
      return "Request body is invalid";
    case "FST_ERR_CTP_EMPTY_JSON_BODY":
    case "FST_ERR_CTP_INVALID_JSON_BODY":
      return "Request body must be JSON";
    default:
      break;
  }
  if (error.name === "SyntaxError" && (error.statusCode === undefined || error.statusCode < 500)) {
    return "Request body must be JSON";
  }
  return null;
};

const jsonRpcRejection = (message: string, body: unknown) => ({
  jsonrpc: "2.0" as const,
  id: jsonRpcId(body),
  error: { code: ValidationErrors.InvalidFields, message },
});

/** Chain names a caller is allowed to hear. localhost and hardhat stay off this list. */
const chainRejectionMessage = (chain: string) => {
  const label = /^[A-Za-z0-9]{1,32}$/.test(chain) ? chain : "requested";
  return `Chain (${label}) is not supported. Supported chains: ${SUPPORTED_CHAINS.join(", ")}`;
};

/**
 * Constant-time comparison of the caller's shared secret against ours.
 * Both sides are hashed first so the comparison is over equal-length buffers and
 * does not reveal the secret's length.
 */
const isAuthorized = (presented: string | undefined): boolean => {
  if (!presented) return false;
  const expected = process.env.PAYMASTER_SHARED_SECRET as string;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

const routes: FastifyPluginAsync = async (server) => {
  // Parser failures are client mistakes. Answer with a JSON-RPC error whose
  // text does not include the payload, and do not report them. Anything else
  // is our failure: log it, and if Sentry's onError hook did not already see a
  // status, capture it here only when it is not a client parse error.
  server.setErrorHandler((error, request, reply) => {
    const message = clientParseErrorMessage(error);
    if (message) {
      return reply.code(200).send(jsonRpcRejection(message, request.body));
    }
    // Sentry's onError hook already captured this when the process was started
    // through src/index.ts. Capturing again here would file the same failure twice.
    console.error("Unhandled request error:", error);
    return reply.code(500).send({ error: "Failed to process request" });
  });

  server.register(cors, {
    origin: "*",
    methods: ["POST", "GET", "OPTIONS"],
  });

  server.get("/", async (req: FastifyRequest, res: FastifyReply) => {
    res.status(200).send("Custom paymaster from SBC");
  });

  server.register(
    async (instance: FastifyInstance, opts: FastifyServerOptions) => {
      instance.get(
        "/ping",
        async (
          req: FastifyRequest<CustomRouteGenericQuery>,
          res: FastifyReply
        ) => {
          res.status(200).send({ message: "pong" });
        }
      );

      instance.register(
        async (chainInstance: FastifyInstance) => {
          // Only the proxy may reach the sponsorship endpoints. Health routes
          // above stay open so platform health checks keep working.
          // onRequest runs before the body is parsed, so a caller without the
          // secret never gets a parser error that describes what they sent.
          chainInstance.addHook("onRequest", async (req: FastifyRequest, res: FastifyReply) => {
            if (req.method === "OPTIONS") return;
            const presented = req.headers[SHARED_SECRET_HEADER];
            if (!isAuthorized(typeof presented === "string" ? presented : undefined)) {
              return res.status(401).send({ error: "Unauthorized" });
            }
          });

          chainInstance.post(
            "/v1/:chain",
            async (
              req: FastifyRequest<CustomRouteGenericParam>,
              res: FastifyReply
            ) => {
              const { chain } = req.params;
              if (!isChainSupported(chain)) {
                return res.code(200).send(jsonRpcRejection(chainRejectionMessage(chain), req.body));
              }

              try {
                const rpcHandler = await getRpcHandler(chain);
                return rpcHandler(req, res);
              } catch (error) {
                // setupHandler already reported this to Sentry. The response
                // stays generic so an internal message never reaches the caller.
                console.error(`Error handling RPC request for chain (${chain}):`, error);
                return res.status(500).send({ error: "Failed to process request" });
              }
            }
          );
        },
        {
          prefix: "/rpc",
        }
      );
    }
  );
};

export default routes;
