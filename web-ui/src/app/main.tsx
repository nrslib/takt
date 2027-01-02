import { createRoot } from 'react-dom/client';
import { applyTranslations } from '../../public/i18n.js';
import { DirectorDashboard } from './dashboard.js';

const root = document.getElementById('director-root');
if (root === null) throw new Error('Director dashboard root is missing');
applyTranslations();
createRoot(root).render(<DirectorDashboard />);
