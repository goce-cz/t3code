import { WS_METHODS } from "@t3tools/contracts/rpc";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const webPushEnvironment = {
  getPublicKey: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web-push:get-public-key",
    tag: WS_METHODS.webPushGetPublicKey,
  }),
  subscribe: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web-push:subscribe",
    tag: WS_METHODS.webPushSubscribe,
  }),
  unsubscribe: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web-push:unsubscribe",
    tag: WS_METHODS.webPushUnsubscribe,
  }),
  sendTest: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web-push:send-test",
    tag: WS_METHODS.webPushSendTest,
  }),
};
