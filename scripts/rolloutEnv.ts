import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const paths = [join(root, '.env')]
if (basename(dirname(root)) === 'releases') paths.push(join(root, '../../shared/.env'))
for (const path of paths) {
    try {
        process.loadEnvFile(path)
        break
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('rollout_env_unreadable')
    }
}
