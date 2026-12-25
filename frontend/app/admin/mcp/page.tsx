import { access, INSTALLATION } from '@/lib/access'
import AdminMcpPage from './console'

export default async function Page() {
  await access.page('mcp', INSTALLATION)
  return <AdminMcpPage />
}
