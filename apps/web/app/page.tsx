import { redirect } from "next/navigation";
import { Chat } from "../components/Chat.tsx";
import { devSession } from "../lib/session.ts";

export default async function Home() {
  if (!(await devSession())) redirect("/accesso");
  return <Chat />;
}
