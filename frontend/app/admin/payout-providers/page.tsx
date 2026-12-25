import { access, INSTALLATION } from '@/lib/access'
import AdminPayoutProvidersPage from './console'

export default async function Page() {
  await access.page('payoutProviders', INSTALLATION)
  return <AdminPayoutProvidersPage />
}
