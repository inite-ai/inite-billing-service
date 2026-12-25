import { access, INSTALLATION } from '@/lib/access'
import AdminPromoCodesPage from './console'

export default async function Page() {
  await access.page('promoCodes', INSTALLATION)
  return <AdminPromoCodesPage />
}
