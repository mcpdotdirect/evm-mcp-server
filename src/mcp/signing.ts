/** How the MCP layer tells a client that a signing tool is off; the gate itself lives in core. */
import { SIGNING_FLAG, type SigningTool } from "../core/signing.js";

export const SIGNING_DESCRIPTION_NOTE = ` Disabled unless the server runs with ${SIGNING_FLAG}=1.`;

export function signingDisabledResult(tool: SigningTool) {
  return {
    content: [{
      type: "text" as const,
      text: `${tool} is disabled: signing and sending tools are off by default. ` +
        `To enable them, restart the server with ${SIGNING_FLAG}=1 in its environment. ` +
        `Only do this if you trust every client that can reach the server, because these tools act on the configured wallet without asking for confirmation.`
    }],
    isError: true
  };
}
