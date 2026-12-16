import { redirect } from "next/navigation";
import { Review } from "../../components/Review.tsx";
import { devSession } from "../../lib/session.ts";

export default async function Revisione() {
  if (!(await devSession())) redirect("/accesso");
  return <Review />;
}
