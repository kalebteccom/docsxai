// `http-basic`: connection-level auth: the browser context answers 401 challenges from the app's
// origin with the role's credentials. Nothing to capture; the strategy emits `contextOptions.httpCredentials`
// and an empty storageState.

import {
  appOriginOf,
  AuthStrategyConfigError,
  emptyStorageState,
  maskSecret,
  type AuthContext,
  type AuthResult,
  type AuthStrategy,
} from "./types.js";

export class HttpBasicStrategy implements AuthStrategy {
  readonly name = "http-basic" as const;

  // eslint-disable-next-line @typescript-eslint/require-await -- a config error has to reject, not throw
  async authenticate(ctx: AuthContext): Promise<AuthResult> {
    const { username, password } = ctx.creds;
    if (!username || !password) {
      throw new AuthStrategyConfigError(
        `http-basic: creds_env must map "username" (${maskSecret(username)}) and "password" (${maskSecret(password)})`,
      );
    }
    const origin = appOriginOf(this.name, ctx.baseURL);
    return {
      storageState: emptyStorageState(),
      contextOptions: { httpCredentials: { username, password, origin } },
    };
  }
}
