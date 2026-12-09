// Initialize Sentry first
import "./instrument.js";
import * as Sentry from "@sentry/node";

// Then import Fastify and other dependencies
import Fastify from "fastify";
import routes, { clientParseErrorMessage } from "./routes";

async function start(port = 3000) {
  const app = Fastify({});

  // Sentry's default treats a reply whose status is still 200 as reportable.
  // Parser failures are 4xx on the error object but the reply status is not
  // set yet, so without this check a bad Content-Type becomes a Sentry issue.
  Sentry.setupFastifyErrorHandler(app, {
    shouldHandleError(error, _request, reply) {
      const candidate = error as Error & { code?: string; statusCode?: number; status?: number };
      if (clientParseErrorMessage(candidate)) return false;
      const status = candidate.statusCode || candidate.status || reply.statusCode;
      if (typeof status === "number" && status >= 400 && status < 500) return false;
      return true;
    },
  });

  app.register(routes, {
    prefix: "/",
  });

  await app.listen({ host: "::", port });
}

const PORT = Number(process.env.PORT) || 3000;

start(PORT)
  .then(() => {
    console.log(`Running on http://[::]:${PORT} (IPv4 & IPv6)`);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
