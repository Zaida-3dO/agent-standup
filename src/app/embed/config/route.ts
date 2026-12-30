// `/embed/config` — the listed app origins, for the message bridge in a framed
// page (docs/embedding.md). Nothing secret: the same list is in the
// `Content-Security-Policy` header of every page.
import { NextResponse } from "next/server";
import { APP_ORIGINS_ENV_VAR, parseAllowedOrigins } from "@/lib/embed/origins";

/** Read from the running process, never fixed when the app is built. */
export const dynamic = "force-dynamic";

export async function GET() {
  const { origins } = parseAllowedOrigins(process.env[APP_ORIGINS_ENV_VAR]);
  return NextResponse.json({ origins });
}
