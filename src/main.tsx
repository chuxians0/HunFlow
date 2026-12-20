import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import Overlay from './Overlay'
import './styles.css'

// overlay 子 WebView 加载 index.html?overlay=1，只渲染浮层下拉
const isOverlay = new URLSearchParams(location.search).has('overlay')
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>{isOverlay ? <Overlay /> : <App />}</React.StrictMode>,
)
