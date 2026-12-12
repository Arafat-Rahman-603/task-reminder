import { headers } from "next/headers";

type Language = "es" | "en";

export async function getServerLanguage(): Promise<Language> {
  const reqHeaders = await headers();
  const raw = reqHeaders.get("x-language");
  return raw === "es" ? "es" : "en";
}
