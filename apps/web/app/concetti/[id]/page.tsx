import { redirect } from "next/navigation";
import { ConceptView } from "../../../components/ConceptView.tsx";
import { devSession } from "../../../lib/session.ts";

export default async function Concetto({ params }: { params: Promise<{ id: string }> }) {
  if (!(await devSession())) redirect("/accesso");
  const { id } = await params;
  return <ConceptView id={id} />;
}
