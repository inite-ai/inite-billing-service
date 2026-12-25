import { access, INSTALLATION } from '@/lib/access'
import AdminPaymentProvidersPage from './console'

export default async function Page() {
  await access.page('paymentProviders', INSTALLATION)
  return <AdminPaymentProvidersPage />
}
