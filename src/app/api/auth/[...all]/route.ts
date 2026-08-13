import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth";

/** Better Auth's own wire protocol — the one exception to "Server Actions only" it needs for itself (plan §1). */
export const { GET, POST } = toNextJsHandler(auth);
