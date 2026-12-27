export {
	LOCAL_CHILD_BACKEND_VERSION,
	LOCAL_CHILD_BACKEND_MODULE_ENV,
	type LocalChildBackend,
	type LocalChildBackendModule,
	type LocalChildBackendInput,
	type LocalChildInvocation,
} from "../runs/shared/local-child-backend.ts";
export type { ChildSession, ChildSessionEvent, ChildSessionLaunch } from "../runs/shared/child-session.ts";
export { createLocalChildBridgeOwner, serveLocalChildSession, type LocalChildBridgeOwner } from "../runs/shared/local-child-bridge.ts";
