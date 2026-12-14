import { UserError } from "./errors.js";

/** One deployed copy of an app: the production site, or a pull request's preview. */
export interface Scope {
  name: string;
  /** "production", or "pull" and the pull request's number. */
  stage: string;
}

export const PRODUCTION = "production";

/** Previews share their variables and state with each other, never with production. */
export type Kind = "production" | "preview";
export const kindOf = (scope: Pick<Scope, "stage">): Kind => (scope.stage === PRODUCTION ? "production" : "preview");

/** Starts every AWS name, so permissions can be limited to one app and kind. */
export const resourcePrefix = ({ name, stage }: Scope): string => `${name}-${stage}`;

export function previewStage(number: string): string {
  if (!/^[1-9]\d{0,6}$/.test(number)) {
    throw new UserError(`"${number}" isn't a pull request number.`, "Use a number, for example --pr 12.");
  }
  // Not "pr": a permission for shop-pr* would also match shop-production.
  return `pull${number}`;
}
