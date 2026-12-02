import { useEffect, useState } from "react";
import { Input } from "../../ui/input";
import { SELECT_CLASS } from "./HttpAgentForm";
import type { EndpointOperation } from "./importEndpointSpec";

export function EndpointSpecImport({
  disabled,
  apply,
  pending,
}: {
  disabled: boolean;
  apply: (operation: EndpointOperation) => void;
  pending: (pending: boolean) => void;
}) {
  const [operations, setOperations] = useState<EndpointOperation[]>([]);
  const [selected, setSelected] = useState("");
  const [reading, setReading] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const awaitingChoice =
    reading ||
    (open && (Boolean(error) || (operations.length > 1 && !selected)));
  useEffect(() => pending(awaitingChoice), [pending, awaitingChoice]);

  async function read(file: File) {
    setError("");
    setOperations([]);
    setSelected("");
    setReading(true);
    try {
      if (file.size > 8 * 1024 * 1024)
        throw new Error("Choose a file smaller than 8 MB");
      const { importEndpointSpec } = await import("./importEndpointSpec");
      const options = importEndpointSpec(await file.text());
      setOperations(options);
      if (options.length === 1) {
        apply(options[0]);
        setSelected(options[0].path);
      }
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Could not read this file",
      );
    } finally {
      setReading(false);
    }
  }

  return (
    <details
      className="space-y-2 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="w-fit cursor-pointer font-medium">
        Import OpenAPI or Swagger file
      </summary>
      <label className="grid gap-1.5">
        API specification (JSON or YAML)
        <Input
          type="file"
          accept=".json,.yaml,.yml"
          disabled={disabled || reading}
          onClick={(event) => {
            event.currentTarget.value = "";
          }}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void read(file);
          }}
        />
      </label>
      {reading && <p role="status">Reading specification…</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}. Choose another file or close import to enter the endpoint
          manually.
        </p>
      )}
      {operations.length > 1 && (
        <label className="grid gap-1.5">
          POST operation
          <select
            className={SELECT_CLASS}
            disabled={disabled}
            value={selected}
            onChange={(event) => {
              const op = operations.find(
                (item) => item.path === event.target.value,
              );
              if (op) {
                setSelected(op.path);
                apply(op);
              }
            }}
          >
            <option value="" disabled>
              Select an operation
            </option>
            {operations.map((op) => (
              <option key={op.path} value={op.path}>
                POST {op.path}
              </option>
            ))}
          </select>
        </label>
      )}
    </details>
  );
}
