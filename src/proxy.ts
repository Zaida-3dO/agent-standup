// Every page says who may frame it: itself, and the apps listed in
// STANDUP_APP_ORIGINS (docs/embedding.md). With nothing listed, nothing
// outside the board can.
//
// Here rather than in `next.config.ts`, whose headers are fixed when the
// image is built; this reads the list from the running process.
import { NextResponse } from "next/server";
import {
  APP_ORIGINS_ENV_VAR,
  frameAncestorsPolicy,
  parseAllowedOrigins,
} from "@/lib/embed/origins";

export function proxy() {
  const response = NextResponse.next();
  const { origins } = parseAllowedOrigins(process.env[APP_ORIGINS_ENV_VAR]);
  response.headers.set("Content-Security-Policy", frameAncestorsPolicy(origins));
  return response;
}

export const config = {
  // Pages, not the API: the API answers JSON, which nothing frames, and a
  // proxy in front of it would buffer every request body.
  matcher: ["/((?!api/|_next/static|_next/image).*)"],
};
