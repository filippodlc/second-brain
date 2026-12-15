import { redirect } from "next/navigation";
import { Spaces } from "../../components/Spaces.tsx";
import { devSession } from "../../lib/session.ts";

export default async function SpacePage() {
  if (!(await devSession())) redirect("/accesso");
  return <Spaces />;
}
