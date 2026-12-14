/** An expected failure. Always says what went wrong and what to do next. */
export class UserError extends Error {
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = "UserError";
  }
}
