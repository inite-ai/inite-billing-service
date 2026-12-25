import { access, INSTALLATION } from '@/lib/access'
import AdminReferralConfigPage from './console'

export default async function Page() {
  await access.page('referralConfig', INSTALLATION)
  return <AdminReferralConfigPage />
}
