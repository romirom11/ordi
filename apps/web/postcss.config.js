import appFrame from './postcss-app-frame.js';

export default {
  plugins: [(await import('tailwindcss')).default, appFrame(), (await import('autoprefixer')).default],
};
