/** A proxied answer is a whole HTTP response to hand back unchanged. */
export interface ProxiedResponse {
  status: number;
  contentType: string;
  body: string;
}

/** The call being answered: what it is and when the gateway took it. */
export interface CallInfo {
  method: string;
  toolName: string | null;
  started: number;
}
