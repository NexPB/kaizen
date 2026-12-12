import { mock } from "bun:test";
import * as github from "./github.ts";

/** The `gh` login tests run as, which the reviewer wrote every PR of; null makes `fetchLogin` fail. */
export const viewer: { login: string | null } = { login: "a" };

await mock.module("./github.ts", () => ({
  ...github,
  fetchLogin: () => (viewer.login === null ? Promise.reject(new Error("gh is not signed in")) : Promise.resolve(viewer.login)),
}));
