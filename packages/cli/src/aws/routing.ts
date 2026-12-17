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

const REFERRER_POLICIES = [
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url",
];

/**
 * CloudFront's response headers policy, from the headers in dply.json. CloudFront
 * refuses common security headers as custom ones, so those go in their own fields.
 */
export function responseHeaders(headers: Record<string, string>) {
  const security: Record<string, object> = {};
  const custom: { header: string; value: string; override: true }[] = [];
  const refuse = (name: string, expected: string) =>
    new UserError(`CloudFront doesn't accept ${name}: ${headers[name]} from dply.json.`, `Use ${expected}.`);

  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "strict-transport-security") {
      const maxAge = value.match(/max-age=(\d+)/i)?.[1];
      if (!maxAge) throw refuse(name, "a value with max-age, such as max-age=63072000; includeSubDomains");
      security.strictTransportSecurity = {
        accessControlMaxAgeSec: Number(maxAge),
        includeSubdomains: /includeSubDomains/i.test(value),
        preload: /preload/i.test(value),
        override: true,
      };
    } else if (lower === "x-frame-options") {
      if (!/^(DENY|SAMEORIGIN)$/i.test(value)) throw refuse(name, "DENY or SAMEORIGIN");
      security.frameOptions = { frameOption: value.toUpperCase(), override: true };
    } else if (lower === "x-content-type-options") {
      if (value.toLowerCase() !== "nosniff") throw refuse(name, "nosniff");
      security.contentTypeOptions = { override: true };
    } else if (lower === "referrer-policy") {
      if (!REFERRER_POLICIES.includes(value.toLowerCase())) throw refuse(name, `one of ${REFERRER_POLICIES.join(", ")}`);
      security.referrerPolicy = { referrerPolicy: value.toLowerCase(), override: true };
    } else if (lower === "content-security-policy") {
      security.contentSecurityPolicy = { contentSecurityPolicy: value, override: true };
    } else if (lower === "x-xss-protection") {
      const match = value.match(/^([01])(?:;\s*mode=block)?(?:;\s*report=(\S+))?$/i);
      if (!match) throw refuse(name, '0, 1, or "1; mode=block"');
      security.xssProtection = {
        protection: match[1] === "1",
        modeBlock: /mode=block/i.test(value),
        ...(match[2] ? { reportUri: match[2] } : {}),
        override: true,
      };
    } else {
      custom.push({ header: name, value, override: true });
    }
  }
  return {
    ...(Object.keys(security).length > 0 ? { securityHeadersConfig: security } : {}),
    ...(custom.length > 0 ? { customHeadersConfig: { items: custom } } : {}),
  };
}
