import { Suspense } from "react";
import { SpendConcept } from "@litellm/lens-ui";

export default function Page() {
  return (
    <Suspense fallback={<main>Opening the Lens concept</main>}>
      <SpendConcept />
    </Suspense>
  );
}
