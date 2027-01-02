// The environment the engine CLI gets when the webhook surface spawns it, for the run and for what a
// strategy exports from its workspace.

import { denyPrivateAppUrl, isEnvFlagOff } from "./app-url.js";

export const EGRESS_GUARD_ENV = "DOCSX_EGRESS_GUARD";
export const EGRESS_DENY_PRIVATE_ENV = "DOCSX_EGRESS_DENY_PRIVATE";

/**
 * The environment a webhook run's engine gets: its request guard is on unless the operator set
 * `DOCSX_EGRESS_GUARD` to an off value (`0`, `false`, `no`), and it refuses private-network
 * addresses too when the backend refuses them in an `app_url` and `DOCSX_EGRESS_DENY_PRIVATE`
 * is not set. A value that is neither on nor off leaves the guard on.
 */
export function webhookEngineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const denyPrivate = env[EGRESS_DENY_PRIVATE_ENV] === undefined && denyPrivateAppUrl(env);
  return {
    ...env,
    ...(isEnvFlagOff(env[EGRESS_GUARD_ENV]) ? {} : { [EGRESS_GUARD_ENV]: "1" }),
    ...(denyPrivate ? { [EGRESS_DENY_PRIVATE_ENV]: "1" } : {}),
  };
}
