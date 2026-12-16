import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "placeholder:text-muted-foreground focus-visible:border-white/25 aria-invalid:border-destructive flex field-sizing-content min-h-16 w-full rounded-lg border border-white/5 bg-surface-2 px-3 py-2 text-[13px] transition-colors outline-none disabled:cursor-not-allowed disabled:opacity-40",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
