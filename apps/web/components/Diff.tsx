export type DiffLine = { op: "same" | "add" | "del"; text: string };

/** Differenza per righe tra due versioni: righe tolte in rosso, aggiunte in verde. */
export function Diff({ lines }: { lines: DiffLine[] }) {
  return (
    <pre className="diff">
      {lines.map((l, i) => (
        <div key={i} className={`diff-${l.op}`}>
          {l.op === "add" ? "+ " : l.op === "del" ? "- " : "  "}
          {l.text}
        </div>
      ))}
    </pre>
  );
}
