import { Redis } from '@upstash/redis';
const kv = Redis.fromEnv();

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method salah' });
  const { username, password } = req.body;
  let users = await kv.get('sellal:users');
  if (!users) {
    users = [
      { username: 'admin', password: 'admin123', role: 'Admin' },
      { username: 'kasir', password: 'kasir123', role: 'Kasir' }
    ];
    await kv.set('sellal:users', users);
  }
  const user = users.find(u => u.username === username && u.password === password);
  if (!user) return res.status(401).json({ message: 'Login gagal!' });
  res.json({ username: user.username, role: user.role });
}
