import { access, INSTALLATION } from '@/lib/access'
import AdminPayoutsPage from './console'

export default async function Page() {
  await access.page('payouts', INSTALLATION)
  return <AdminPayoutsPage />
}
