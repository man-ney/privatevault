import { createApp } from 'vue';
import App from './App.vue';
import { applyTheme, currentTheme } from './theme.js';
import './style.css';

applyTheme(currentTheme()); // before mounting, so the first paint already uses the right theme
createApp(App).mount('#app');
