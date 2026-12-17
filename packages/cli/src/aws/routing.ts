import type { Redirect } from "../config.js";
import { UserError } from "../errors.js";

/** CloudFront's limit on a function's code. */
const MAX_FUNCTION_BYTES = 10_240;

interface Rule {
  host?: string;
  /** Matches paths that start with it. */
  prefix?: string;
  /** Matches only this path. */
  exact?: string;
  to: string;
  /** Whether what the prefix didn't cover is added to `to`. */
  wildcard: boolean;
  status: 307 | 308;
}

export function compileRedirects(redirects: Redirect[]): Rule[] {
  return redirects.map((redirect) => {
    const from = redirect.from ?? "/*";
    const wildcard = redirect.to.endsWith("*");
    return {
      ...(redirect.host ? { host: redirect.host } : {}),
      ...(from.endsWith("*") ? { prefix: from.slice(0, -1) } : { exact: from }),
      to: wildcard ? redirect.to.slice(0, -1) : redirect.to,
      wildcard,
      // 308 and 307 keep the method, so a form sent to an old address still arrives.
      status: redirect.permanent === false ? 307 : 308,
    };
  });
}

/**
 * Adds redirects to a CloudFront viewer-request function. They are checked first,
 * and the function's own work runs only when none matches. Written for
 * CloudFront's JavaScript, which is close to ES5.
 */
export function withRedirects(code: string, redirects: Redirect[] = []): string {
  if (redirects.length === 0) return code;
  if (code.split("function handler(event)").length !== 2) throw new Error("Expected one handler in the viewer function");
  const combined = `${code.replace("function handler(event)", "function inner(event)")}
var RULES = ${JSON.stringify(compileRedirects(redirects))};
function query(qs) {
  var parts = [];
  for (var key in qs) {
    var values = qs[key].multiValue || [qs[key]];
    for (var i = 0; i < values.length; i++) parts.push(values[i].value === "" ? key : key + "=" + values[i].value);
  }
  return parts.join("&");
}
function redirect(request) {
  var host = request.headers.host ? request.headers.host.value : "";
  for (var i = 0; i < RULES.length; i++) {
    var rule = RULES[i];
    if (rule.host && rule.host !== host) continue;
    var rest = "";
    if (rule.prefix !== undefined) {
      if (request.uri.indexOf(rule.prefix) !== 0) continue;
      rest = request.uri.slice(rule.prefix.length);
    } else if (request.uri !== rule.exact) continue;
    var location = rule.wildcard ? rule.to + rest : rule.to;
    var extra = query(request.querystring);
    if (extra) location += (location.indexOf("?") === -1 ? "?" : "&") + extra;
    return {
      statusCode: rule.status,
      statusDescription: rule.status === 308 ? "Permanent Redirect" : "Temporary Redirect",
      headers: { location: { value: location } },
    };
  }
}
function handler(event) {
  return redirect(event.request) || inner(event);
}`;
  if (Buffer.byteLength(combined) > MAX_FUNCTION_BYTES) {
    throw new UserError("The redirects in dply.json are too long for CloudFront.", "Use fewer rules, or * to cover many paths with one.");
  }
  return combined;
}
