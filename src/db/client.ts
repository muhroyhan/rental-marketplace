import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { env } from "@/env";
import * as schema from "./schema";

// `max` must be entirely absent to get the driver's own default — passing `max: undefined`
// is not equivalent (the driver checks `"max" in options`, not whether the value is set).
const queryClient = postgres(env.DATABASE_URL, env.DATABASE_POOL_MAX ? { max: env.DATABASE_POOL_MAX } : undefined);

export const db = drizzle(queryClient, { schema });
