# Backlog

Follow-ups noted while making paid orders fulfillable (branch `claude/fulfillable-orders`). Not blocking launch.

| Item | Why it is deferred |
|------|--------------------|
| Remove the legacy root `api/` folder (`api/checkout.ts`, `api/stripe/webhook.ts`) | Vite-era Vercel functions superseded by `app/api/checkout/route.ts` and `app/api/webhook/route.ts`. Still read `VITE_*` env names. Deleting needs the owner to confirm no Stripe webhook endpoint still points at `/api/stripe/webhook`. |
| Set `typescript.ignoreBuildErrors: false` (and `eslint.ignoreDuringBuilds: false`) in `next.config.ts` | `npx tsc --noEmit` is clean today (0 errors), but `next lint` has 47 pre-existing errors (mostly `no-explicit-any` in `src/sections`). Flip `ignoreBuildErrors` first (safe now); fix lint before flipping `ignoreDuringBuilds`. |
| Update `docs/AGENT_PLAYBOOK.md` and `.cursor/rules/madcap.md` to the `NEXT_PUBLIC_*` env names | Still describe the `VITE_*` convention. |
| Order confirmation email | `RESEND_API_KEY` is read nowhere yet; the webhook is the natural place to send a receipt. |
