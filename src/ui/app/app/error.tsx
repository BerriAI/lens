"use client";

export default function WorkspaceError() {
  return (
    <main role="alert" className="mx-auto my-16 max-w-md space-y-4 px-6">
      <h1 className="text-xl font-semibold">Lens couldn’t display this page</h1>
      <p className="text-sm text-muted-foreground">Reload Lens to reopen this view.</p>
      <button
        className="rounded-md border px-3 py-2 text-sm"
        onClick={() => window.location.reload()}
      >
        Reload Lens
      </button>
    </main>
  );
}
