import { access, INSTALLATION } from '@/lib/access'
import AdminWebhooksPage from './console'

export default async function Page() {
  await access.page('webhooks', INSTALLATION)
  return <AdminWebhooksPage />
}
