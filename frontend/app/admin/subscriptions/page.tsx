import { access, INSTALLATION } from '@/lib/access'
import AdminSubscriptionsPage from './console'

export default async function Page() {
  await access.page('subscriptions', INSTALLATION)
  return <AdminSubscriptionsPage />
}
