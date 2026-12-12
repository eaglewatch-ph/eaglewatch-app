// components/admin/deployment-stats/DigestEmailFrame.tsx
// A stored (or previewed) digest email shown in the app. The HTML is an email body we generated, but it is still markup shown inside an
// admin page, so it renders in a fully sandboxed iframe: `sandbox=""` means no scripts, no same-origin, no forms, no popups, no top
// navigation (Review Focus 8). Never add an `allow-*` token here. No hooks, no clock: usable from server and client trees.
export function DigestEmailFrame({ html, title }: { html: string; title: string }) {
  return (
    <iframe
      title={title}
      srcDoc={html}
      sandbox=""
      referrerPolicy="no-referrer"
      className="h-[640px] w-full rounded-md border bg-card"
    />
  )
}
