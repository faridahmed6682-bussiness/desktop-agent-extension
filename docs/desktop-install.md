# Desktop ইনস্টল ও ব্যবহার

Desktop Chrome, Edge ও Firefox-এ যেকোনো browser কাজের জন্য এই সংস্করণ।

## Chrome / Edge (desktop)
1. Release থেকে chrome zip নামিয়ে unzip করুন।
2. Chrome-এ `chrome://extensions` (Edge-এ `edge://extensions`) খুলুন।
3. Developer mode চালু করে **Load unpacked** চেপে unzip করা folder বেছে নিন।
4. Toolbar-এ extension pin করুন; icon চাপলেই side panel খুলবে।

## Firefox (desktop)
1. Release থেকে firefox zip নামান।
2. `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → zip-এর ভেতরের `manifest.json` বেছে নিন।
3. Sidebar-এ প্যানেল খুলবে। স্থায়ী ইনস্টলের জন্য AMO signed XPI লাগবে।

## Desktop কাজ
বাংলায় নির্দেশ দিন: পেজ খোলা, খোঁজা, form ভরা, click/type/scroll, coding mode,
GitHub repo কাজ, website builder import — সব panel থেকেই। Password/OTP/CAPTCHA/
payment ধাপে agent থেমে যাবে, আপনি নিজে করবেন।

## Offline বাংলা OCR (Tesseract)
Extension-এ Tesseract bundle থাকলে `ben+eng` offline OCR চলবে (Apache-2.0, licence/NOTICE সহ vendor করতে হবে, CDN নয়)। Bundle না থাকলে browser-এর built-in OCR, তাও না থাকলে লেখা paste। ছবি কোনো ক্ষেত্রেই OCR-এর জন্য বাইরে যায় না।
