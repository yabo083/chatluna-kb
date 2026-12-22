import type { Context } from 'cordis'
import zh from './locales/zh.yml'
import en from './locales/en.yml'

export default function apply(ctx: Context) {
  ctx.locale.register('kb', { zh, en })
  ctx.slots.route({
    path: '/kb',
    page: async () => (await import('./page.tsx')).KbPage,
    title: () => ctx.locale.translate('kb', 'title'),
    icon: 'database',
    order: 40,
    group: 'capabilities',
    groupOrder: 35
  })
}
