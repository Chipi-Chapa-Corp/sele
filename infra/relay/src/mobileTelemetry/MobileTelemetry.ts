import { RelayApi } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const layerApi = HttpApiBuilder.group(RelayApi, "mobileTelemetry", (handlers) =>
  handlers.handleRaw("ingest", () => Effect.succeed(HttpServerResponse.empty({ status: 204 }))),
);
