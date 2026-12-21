import * as React from "react"
import { Check, ChevronDown } from "lucide-react"

import { cn } from "@/lib/utils"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"

export type ComboboxOption = {
  value: string
  label: string
  /** Extra text that should also match when typing (e.g. a code). */
  keywords?: string
}

type ComboboxProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "value" | "defaultValue" | "onChange"> & {
  options: readonly ComboboxOption[]
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  placeholder?: string
  searchPlaceholder?: string
  emptyText?: string
  contentClassName?: string
}

/**
 * A dropdown you can type into: the list narrows to the options whose label
 * contains what was typed. Typing while the closed field has focus opens it
 * with those letters already entered.
 */
const Combobox = React.forwardRef<HTMLButtonElement, ComboboxProps>(
  (
    {
      options,
      value,
      defaultValue,
      onValueChange,
      placeholder = "Select...",
      searchPlaceholder = "Type to search...",
      emptyText = "No matches found.",
      className,
      contentClassName,
      disabled,
      onKeyDown,
      ...props
    },
    ref
  ) => {
    const [open, setOpen] = React.useState(false)
    const [search, setSearch] = React.useState("")
    const [innerValue, setInnerValue] = React.useState(defaultValue ?? "")
    const current = value !== undefined ? value : innerValue
    const selected = options.find((o) => o.value === current)

    const filtered = React.useMemo(() => {
      const q = search.trim().toLowerCase()
      if (!q) return options
      return options.filter((o) => `${o.label} ${o.keywords ?? ""}`.toLowerCase().includes(q))
    }, [options, search])

    const handleOpenChange = (next: boolean) => {
      setOpen(next)
      if (!next) setSearch("")
    }

    const choose = (v: string) => {
      if (value === undefined) setInnerValue(v)
      if (v !== current) onValueChange?.(v)
      handleOpenChange(false)
    }

    return (
      <Popover open={open} onOpenChange={handleOpenChange} modal>
        <PopoverTrigger asChild>
          <button
            ref={ref}
            type="button"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            className={cn(
              "flex h-9 w-full items-center justify-between whitespace-nowrap rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm ring-offset-background focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              className
            )}
            onKeyDown={(e) => {
              onKeyDown?.(e)
              if (e.defaultPrevented || open) return
              if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault()
                setSearch(e.key)
                setOpen(true)
              } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault()
                setOpen(true)
              }
            }}
            {...props}
          >
            <span className={cn("line-clamp-1 text-left", !selected && "text-muted-foreground")}>
              {selected ? selected.label : placeholder}
            </span>
            <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className={cn("w-[--radix-popover-trigger-width] min-w-[12rem] p-0", contentClassName)}
        >
          <Command shouldFilter={false}>
            <CommandInput value={search} onValueChange={setSearch} placeholder={searchPlaceholder} />
            <CommandList className="max-h-60">
              <CommandEmpty>{emptyText}</CommandEmpty>
              {filtered.length > 0 && (
                <CommandGroup>
                  {filtered.map((o) => (
                    <CommandItem key={o.value} value={o.value} onSelect={() => choose(o.value)}>
                      <Check className={cn("h-4 w-4", o.value === current ? "opacity-100" : "opacity-0")} />
                      {o.label}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    )
  }
)
Combobox.displayName = "Combobox"

export { Combobox }
