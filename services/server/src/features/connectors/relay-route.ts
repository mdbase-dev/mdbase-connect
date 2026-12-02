import type { FastifyInstance } from "fastify";
import type { DatabasePool } from "../../database-types.js";
import type { RelayHub } from "../relay/relay.js";
import { connectorFromRequest } from "../../platform/request-authentication.js";
import { classifyConnectorFrame, meterWebSocket, type EgressMeter } from "../usage/egress.js";

interface ConnectorRelayRouteOptions {
  db: DatabasePool;
  relay: RelayHub;
  egress: EgressMeter;
}

export function registerConnectorRelayRoute(
  app: FastifyInstance,
  options: ConnectorRelayRouteOptions
): void {
  app.get("/v1/relay", { websocket: true }, async (socket, request) => {
    meterWebSocket(socket, options.egress, classifyConnectorFrame);
    const handshake = options.relay.beginHandshake(socket);
    const connector = await connectorFromRequest(request, options.db);
    if (!connector) {
      socket.close(4003, "Invalid connector credential");
      return;
    }
    try {
      await options.relay.attach(connector.id, socket, handshake);
    } catch {
      request.log.warn("connector relay session setup failed");
      if (socket.readyState < 2) {
        socket.close(1011, "Connector session setup failed");
      }
    }
  });
}
