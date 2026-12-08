import { createRoot } from 'react-dom/client';
import { DirectorDashboard } from './dashboard.js';

const root = document.getElementById('director-root');
if (root === null) throw new Error('Director dashboard root is missing');
createRoot(root).render(<DirectorDashboard />);
