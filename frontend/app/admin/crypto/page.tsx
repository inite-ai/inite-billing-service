import { access, INSTALLATION } from '@/lib/access'
import AdminCryptoPage from './console'

export default async function Page() {
  await access.page('crypto', INSTALLATION)
  return <AdminCryptoPage />
}
