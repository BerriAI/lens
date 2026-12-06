import { Suspense } from "react";
import { OpeningLens, Workspace } from "./workspace";

export default function Page() {
  return (
    <Suspense fallback={<OpeningLens />}>
      <Workspace />
    </Suspense>
  );
}
