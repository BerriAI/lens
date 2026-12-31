"use client";

import { Download, Loader2 } from "lucide-react";
import { useState } from "react";

import { cn } from "../../../../lib/cva.config";
import { toast } from "../../../../lib/toast";
import { Button } from "../../../ui/button";

interface DownloadButtonProps {
  readonly label: string;
  readonly onDownload: () => Promise<string>;
  readonly className?: string;
  readonly testId?: string;
}

export function DownloadButton({ label, onDownload, className, testId }: DownloadButtonProps) {
  const [isDownloading, setIsDownloading] = useState(false);

  const handleClick = async () => {
    if (isDownloading) return;
    setIsDownloading(true);
    try {
      const message = await onDownload();
      toast.success(message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Could not ${label.toLowerCase()}`);
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      disabled={isDownloading}
      onClick={() => void handleClick()}
      aria-label={label}
      title={label}
      data-testid={testId}
      className={cn("text-muted-foreground", className)}
    >
      {isDownloading ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
    </Button>
  );
}
