import type { McpServer } from "@modelcontextprotocol/server";
import { redactError, redactValue } from "../core/redact.js";

export { redactError, redactValue };

/** Registration methods whose last argument is a handler that returns content to the caller. */
const HANDLER_METHODS = new Set(["registerTool", "registerResource", "registerPrompt", "tool", "resource", "prompt"]);

function wrapHandler<F extends (...args: never[]) => unknown>(handler: F): F {
  return (async (...args: Parameters<F>) => {
    try {
      return redactValue(await handler(...args));
    } catch (error) {
      throw redactError(error);
    }
  }) as unknown as F;
}

/**
 * A view of a ResourceTemplate whose list and complete callbacks are redacted too. The template
 * is the receiver of its own getters, so its private state stays reachable.
 */
function redactTemplate(template: object): object {
  return new Proxy(template, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (property === "listCallback" && typeof member === "function") return wrapHandler(member as () => unknown);
      if (property === "completeCallback" && typeof member === "function") {
        return (variable: string) => {
          const callback = (member as (v: string) => unknown).call(target, variable);
          return typeof callback === "function" ? wrapHandler(callback as () => unknown) : callback;
        };
      }
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

/**
 * Returns a view of the server whose registration methods wrap every handler, so no tool,
 * resource or prompt result, and no thrown error, can carry a configured RPC URL, private key,
 * mnemonic or API key back to the caller. viem puts the request URL into its error text, and
 * keyed URLs carry the key. A ResourceTemplate's list and complete callbacks are wrapped too.
 * Completion callbacks inside a prompt's argument schema are not; the server registers none.
 */
export function withRedaction(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, property, receiver) {
      const member = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || !HANDLER_METHODS.has(property) || typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const last = args.length - 1;
        const wrapped = args.map((arg, index) => {
          if (index === last && typeof arg === "function") return wrapHandler(arg as (...a: unknown[]) => unknown);
          // registerResource(name, template, ...): a template carries list and complete callbacks.
          if (index === 1 && arg !== null && typeof arg === "object" && "uriTemplate" in arg) return redactTemplate(arg);
          return arg;
        });
        return (member as (...a: unknown[]) => unknown).apply(target, wrapped);
      };
    },
  });
}
