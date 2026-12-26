# গোপনীয়তা নীতি (Privacy Policy) — Desktop Browser Agent

> এই নীতির স্থায়ী ঠিকানা: https://github.com/faridahmed6682-bussiness/desktop-agent-extension/blob/main/docs/privacy-policy.md

> সর্বশেষ হালনাগাদ: ২৬ ডিসেম্বর ২০২৬
> ডেভেলপার: faridahmed6682-bussiness · যোগাযোগ: https://github.com/faridahmed6682-bussiness/desktop-agent-extension/issues

## ১. সহজ কথায় সারসংক্ষেপ

এই এক্সটেনশনটি আপনার নির্দেশে ওয়েবপেজ পড়ে এবং আপনার বেছে নেওয়া AI মডেল প্রোভাইডারের কাছে সেই পেজের লেখা পাঠিয়ে উত্তর/কাজের পরিকল্পনা তৈরি করে।

- **ডিফল্ট অবস্থায় আমাদের সার্ভারে কিছু যায় না।** পেয়ারিং, GitHub বা ফোনে স্ক্যান (§২ক) চালু না করলে ডেটা শুধু আপনার বেছে নেওয়া AI মডেল প্রোভাইডারের কাছেই যায়।
- **API key আপনার ডিভাইসে সেভ থাকে** — ব্রাউজারের লোকাল স্টোরেজে (`browser.storage.local` / `chrome.storage.local`)। কাজ চালানোর সময় key পাঠানো হয় **শুধু আপনার বেছে নেওয়া প্রোভাইডারের কাছে** (Authorization header-এ, HTTPS-এ)। আপনার নিজের API key কখনো পেয়ারিং সার্ভার বা GitHub-এ পাঠানো হয় না।
- ডেটা যায় শুধু **আপনি নিজে যে মডেল প্রোভাইডার/ঐচ্ছিক সেবা বেছে নিয়েছেন** তার কাছেই, এবং শুধু যখন আপনি নিজে একটি কাজ (task) চালান।
- **ভয়েস শুধু আপনি মাইক/Live বোতামে চাপ দিলেই চালু হয়** — নিজে থেকে কখনো শোনে না। **Gemini Live** চালালে আপনার মাইকের শব্দ (audio) Google-এর Gemini সার্ভারে যায়। সাধারণ **Web Speech (`bn-BD`)** ভয়েসে মাইকের শব্দ ব্রাউজারের নিজস্ব speech service-এ যেতে পারে (ব্রাউজারভেদে — যেমন Chrome-এ Google-এর speech service)। বিস্তারিত §২-তে।
- আমরা বিজ্ঞাপন, ট্র্যাকিং বা ডেটা বিক্রির জন্য কোনো তথ্য সংগ্রহ করি না।

## ২. কোন ডেটা, কোথায় যায়

আপনি যখন এক্সটেনশনকে কোনো কাজ করতে বলেন, তখন কাজটি সম্পন্ন করার জন্য নিচের তথ্য আপনার বেছে নেওয়া মডেল প্রোভাইডারের API-তে পাঠানো হতে পারে:

| ডেটা | কেন পাঠানো হয় |
|---|---|
| বর্তমান পেজের লেখা (page text, সীমিত পরিমাণ; স্ক্রলের নিচে থাকা অংশসহ — below-fold উপাদানের লেবেলও যেতে পারে) | পেজে কী আছে তা মডেলকে বোঝাতে |
| select/dropdown-এর অপশন তালিকা | কোন অপশন বাছতে হবে তা বুঝতে |
| iframe-এর শিরোনাম ও ঠিকানা (src, query/fragment বাদে; iframe-এর ভেতরের লেখা নয়) | এমবেড করা অংশ চিনতে |
| বাটন, লিংক, ইনপুট ঘরের লেবেল/নাম (element labels) | কোন উপাদানে ক্লিক/টাইপ করতে হবে তা চিনতে |
| গোপন নয় এমন ঘরের বর্তমান মান (non-secret field values) | ঘরে আগে থেকে কী লেখা আছে তা বুঝতে |
| লিংকের ঠিকানা (href) — query/fragment বাদ দিয়ে | লিংকটা কোথায় যাবে তা বুঝতে |
| পেজের ঠিকানা (URL, query/fragment বাদে) ও শিরোনাম (title) | প্রসঙ্গ (context) বোঝাতে |
| আপনার লেখা নির্দেশ (prompt/task) | আপনি কী করতে চান তা জানাতে |
| আগের ধাপগুলোর ইতিহাস — কোন বোতামে ক্লিক, **কী লেখা টাইপ করা হয়েছে**সহ | একই কাজের পরের ধাপ ঠিকমতো করতে |
| ভয়েসে বলা নির্দেশের লেখা (transcript) — কাজ শুরু হলে নির্দেশ/ইতিহাস হিসেবে | বলা কাজটা সম্পন্ন করতে |

এই ডেটা পাঠানো হয় সরাসরি আপনার ব্রাউজার থেকে প্রোভাইডারের সার্ভারে। Base URL **https:// হতে বাধ্য** করা হয় — একমাত্র ব্যতিক্রম আপনি নিজে বসালে নিজের কম্পিউটারের localhost dev endpoint, যেখানে API key/পেজের ডেটা http-তে সেই লোকাল ঠিকানাতেই যায়। অন্য কোনো http ঠিকানায় API key বা পেজের ডেটা পাঠানো হয় না। মাঝখানে ডেভেলপারের কোনো সার্ভার থাকে না।

**ভয়েস ও মাইকের শব্দ (audio):**

- **Gemini Live (🔴 Live বলুন):** আপনি বোতামে চাপ দিয়ে ব্রাউজারের মাইক অনুমতি দিলে, মাইকের শব্দ সরাসরি আপনার ব্রাউজার থেকে Google-এর Gemini Live সার্ভারে পাঠানো হয় — WebSocket (`wss://generativelanguage.googleapis.com`, `BidiGenerateContent`) দিয়ে, 16 kHz PCM audio হিসেবে। সঙ্গে যায় আপনার সেভ করা Gemini API key (শুধু Google-এর কাছেই, ওই সংযোগের query-তে; লগে বা প্যানেলে কখনো দেখানো হয় না) এবং বেছে নেওয়া Live মডেলের নাম। Google ফেরত পাঠায় মডেলের মুখের উত্তর (audio) ও আপনার কথার লেখা (input transcription)। Live বন্ধ করলে (আবার বোতামে চাপ / **থামুন** / "থামো") মাইকের stream ও সংযোগ বন্ধ হয়ে যায়। এক্সটেনশন নিজে মাইকের শব্দের কোনো recording সেভ করে না; কিন্তু Google-এর কাছে পৌঁছানো শব্দ কীভাবে সংরক্ষণ/ব্যবহার হবে তা Google/Gemini-র নিজস্ব নীতির অধীন। Live-এর জন্য পেজের লেখা Google-কে পাঠানো হয় না — তবে transcription থেকে কাজ শুরু হলে, সেই নির্দেশ ও পেজের তথ্য উপরের তালিকা অনুযায়ী আপনার বেছে নেওয়া মডেল প্রোভাইডারের কাছে যায় (সেটি Gemini লেন হলে Google-এর কাছেই)।
- **সাধারণ ভয়েস — Web Speech (`bn-BD`, প্যানেলের মাইক ও mini overlay-র 🎤 বলুন):** এটি ব্রাউজারের নিজস্ব `SpeechRecognition` সুবিধা। ব্রাউজারভেদে মাইকের শব্দ ব্রাউজার নির্মাতার speech service-এ পাঠিয়ে লেখায় রূপান্তর করা হতে পারে (যেমন Chrome/Chromium-ভিত্তিক ব্রাউজারে Google-এর speech service; Firefox-এ সমর্থন সীমিত/নাও থাকতে পারে)। এক্সটেনশন কাঁচা মাইক-শব্দ পায়ও না, সেভও করে না — পায় শুধু তৈরি লেখা (transcript), যা নির্দেশের ঘরে বসে; কাজ শুরু হলে তা নির্দেশ হিসেবে আপনার বেছে নেওয়া প্রোভাইডারের কাছে যায়। ওই speech service শব্দ কীভাবে রাখে, তা সেই ব্রাউজার/সার্ভিসের নীতির অধীন।
- দুই ক্ষেত্রেই মাইক চালু হয় **শুধু আপনার চাপে** (প্যানেলের মাইক, **🔴 Live বলুন**, বা mini overlay-র 🎤 বলুন) এবং ব্রাউজারের মাইক অনুমতি লাগে। অনুমতি না দিলে বা পরে ব্রাউজারের site settings থেকে বন্ধ করে দিলে ভয়েস চলবে না — লিখে নির্দেশ দেওয়া সবসময়ই যাবে। আশেপাশের অন্য মানুষের কথা বা গোপন কথা মাইক চালু থাকা অবস্থায় বলবেন না।

**ট্যাবের তথ্য (লোকাল):** কোন ট্যাবে কাজ হবে তা ঠিক করতে এক্সটেনশন ব্রাউজারের কাছে খোলা ট্যাবগুলোর তালিকা চায় (`tabs.query`) এবং আপনি কোন ট্যাব থেকে প্যানেল খুলেছেন ও ট্যাব বদলের ক্রম মনে রাখে — এটি ব্রাউজারের session/local storage-এ সংরক্ষিত থাকে (tab capture persistence), যাতে প্যানেল আবার খুললেও সঠিক ট্যাব পাওয়া যায়; পুরনো capture মেয়াদ শেষে বাদ যায়। এই তালিকা **ডিভাইসের বাইরে যায় না** — মডেলের কাছে যায় শুধু নির্দিষ্ট (pinned) ট্যাবের পেজের তথ্য, উপরের তালিকা অনুযায়ী। সফল পথের সীমিত route cache (v1; শুধু query/fragment/credential ও সংবেদনশীল path ছাড়া পরিষ্কার navigate, scroll/back/wait ও সাধারণ ক্লিক; টাইপ করা লেখা/গোপন/ঝুঁকির ধাপ বা সংবেদনশীল নির্দেশ নয়) ও লেনের চাবিগুলোও শুধু ডিভাইসের `storage.local`-এ থাকে। কোনো telemetry/analytics নেই।

**গুরুত্বপূর্ণ:** ডেটা প্রোভাইডারের কাছে পৌঁছানোর পর সেটি কীভাবে সংরক্ষণ/ব্যবহার হবে, তা সেই প্রোভাইডারের নিজস্ব গোপনীয়তা নীতির অধীন। কোন প্রোভাইডার ব্যবহার করবেন, তা সম্পূর্ণ আপনার সিদ্ধান্ত। সংবেদনশীল পেজে কাজ চালানোর আগে সেই প্রোভাইডারের নীতি পড়ে নিন।

## ২ক. কম্পিউটার দোকান — কাস্টমার প্রোফাইল, ফোনে স্ক্যান ও ছবি

Desktop সংস্করণে দোকানের কাজের জন্য কাস্টমারের ব্যক্তিগত তথ্য
(`personallyIdentifyingInfo`) ব্যবহার হয়। কোন তথ্য কোথায় যায়:

- **কাস্টমার প্রোফাইল** (নাম, পিতা-মাতার নাম, জন্ম তারিখ, NID/জন্ম
  নিবন্ধন নম্বর, মোবাইল, ইমেইল, ঠিকানা, জেলা/উপজেলা, লিঙ্গ, ধর্ম,
  পেশা): কাস্টমারের অনুমতির টিক দিলে শুধু এই কম্পিউটারের
  `storage.local`-এ সেভ হয়। দোকানের **PIN বসালে** তথ্য
  AES-GCM দিয়ে encrypted অবস্থায় থাকে, ৫ মিনিট নিষ্ক্রিয় থাকলে
  নিজে lock হয়, আর সেভের **৩০ দিন পর মেয়াদ শেষে মুছে যায়**।
  PIN না বসালে আগের মতো plain অবস্থায় থাকে — PIN বসানোই সুপারিশ।
  PIN ভুলে গেলে encrypted তথ্য ফেরত পাওয়া যাবে না।
- **ফর্ম পূরণ:** অপারেটর নিজে নিশ্চিত করলে প্রোফাইলের তথ্য শুধু
  খোলা আবেদনের সাইটের ফর্মে বসে (সেই সাইটে Submit করলে তথ্য ওই
  সাইটের কাছেই যাবে, তাদের নীতির অধীন)। পাসওয়ার্ড/OTP/CAPTCHA/
  পেমেন্টের ঘর কখনো পূরণ হয় না।
- **মডেলে কাস্টমার তথ্য বন্ধ:** দোকান থেকে পূরণ করা, reload-এর পর
  prefilled থাকা, বা ব্যক্তিগত তথ্যসহ পেজে এজেন্ট চালালে ঘরের
  মান, select/dropdown-এর বাছাই, পেজের লেখার সারসংক্ষেপ
  (excerpt/outline) এবং **vision স্ক্রিনশট মডেলে পাঠানো হয় না**।
  এই ব্লক heuristic শনাক্তকরণের ওপর নির্ভর করে (ঘরের লেবেল/ধরন ও
  দোকান-পূরণের চিহ্ন; পেজের ঠিকানার hash মাত্র ২৪ ঘণ্টা মনে রাখা
  হয় reload-এর পরেও ব্লক রাখতে — কাস্টমারের কোনো মান নয়)।
- **ফোনে স্ক্যান:** QR session চালু করলে ফোনে তোলা কাগজের ছবি
  ডেভেলপারের সার্ভার (`https://website-builder-agent-1vp3.onrender.com`)
  হয়ে এই কম্পিউটারে আসে; ডাউনলোডের পর সার্ভারের কপি মুছে ফেলার
  অনুরোধ পাঠানো হয় এবং session-এর মেয়াদ থাকে। ছবি থেকে লেখা
  (OCR) এই কম্পিউটারেই বের করা হয়, যাচাই না করে ফর্মে বসে না।
  সার্ভার/নেটওয়ার্ক ব্যর্থ হলে কপি মুছতে দেরি হতে পারে — সংবেদনশীল
  কাগজে এই ঝুঁকি জেনে ব্যবহার করুন।
- **ছবি:** পাসপোর্ট/resize/local পরিষ্কার এই কম্পিউটারেই হয়, ছবি
  কোথাও যায় না। বাইরের AI ছবি-সাইট (যেমন Gemini/Grok ও তালিকার
  অন্যান্য সাইট) ব্যবহার করলে প্রতিবার কাস্টমারের অনুমতির টিক ও
  সাইটের তালিকা দেখানোর পরই ছবি সেই সাইটগুলোতে যায়; ওই সাইটের
  নিজস্ব নীতি প্রযোজ্য (ছবি training-এ যেতে পারে, মুখ বদলাতে
  পারে)। NID/passport-এর ছবিতে local পরিষ্কারই ব্যবহার করুন।
  ছবি/PDF প্রসেসিংয়ে EXIF/metadata নতুন ফাইলে রাখা হয় না
  (canvas দিয়ে নতুন করে তৈরি হয়)।

## ৩. Firefox (AMO) ডেটা সংগ্রহ ঘোষণা

Mozilla Add-ons (AMO)-এর ঘোষণা অনুযায়ী এই এক্সটেনশন নিচের ধরনের ডেটা সংগ্রহ/প্রেরণ করে, শুধুমাত্র উপরে বর্ণিত উদ্দেশ্যে এবং শুধু আপনার বেছে নেওয়া প্রোভাইডারের কাছে:

- **`websiteContent`** — পেজের লেখা, উপাদানের লেবেল ও গোপন নয় এমন ঘরের মান।
- **`browsingActivity`** — বর্তমান পেজের URL (query/fragment বাদে)/শিরোনাম ও লিংকের ঠিকানা।
- **`websiteActivity`** — পেজে করা কাজের ইতিহাস (কোন বোতামে ক্লিক/কী টাইপ করা হয়েছে)।
- **`searchTerms`** — আপনার নির্দেশ ও টাইপ করা খোঁজার শব্দ, যা মডেলের কাছে যায়।
- **`authenticationInfo`** — লগইন-প্রসঙ্গের তথ্য মডেলের কাছে যেতে পারে এবং আপনার API key আপনার বেছে নেওয়া প্রোভাইডারের কাছে পাঠানো হয়।
- **`personallyIdentifyingInfo`** — দোকানের কাস্টমার প্রোফাইল, ফোনে স্ক্যান করা কাগজ ও কাস্টমারের ছবি (§২ক)। এজন্য এটি desktop manifest-এ `required`; কাস্টমার তথ্য মডেলের পেজ-সারসংক্ষেপ/স্ক্রিনশট থেকে বন্ধ রাখা হয়।

**ভয়েসের ক্যাটাগরি:** উপরের ছয়টি ক্যাটাগরি বর্তমান Firefox manifest-এ (`build.mjs` থেকে তৈরি) `required`, আর ভয়েসের **`personalCommunications`** `optional` হিসেবে ঘোষিত (ভয়েস ঐচ্ছিক; লিখে নির্দেশ দিলে মাইক ছাড়াই সব কাজ চলে)। Firefox optional ডেটা-অনুমতি নিজে থেকে দেয় না, তাই কোডে runtime gate আছে: প্যানেলের মাইক/Live শুরুর আগে `permissions.getAll()` দিয়ে যাচাই করে প্রয়োজনে `permissions.request({ data_collection: [...] })` দিয়ে সম্মতি চাওয়া হয়, আর mini overlay-র মাইক শুরুর আগেও একই যাচাই হয়। অনুমতি না থাকলে, যাচাই ব্যর্থ হলে বা উত্তর না এলে ভয়েস চালু হয় না (fail-closed) — লিখে নির্দেশ দেওয়া তখনও যাবে। ব্যবহারকারী `about:addons`-এর *Permissions and data* থেকে এই অনুমতি যেকোনো সময় বন্ধ করতে পারবেন।

এছাড়া অন্য কোনো ক্যাটাগরির ডেটা (যেমন অবস্থান বা স্বাস্থ্য তথ্য) আলাদাভাবে সংগ্রহ করা হয় না; তবে মনে রাখুন, আপনি যে পেজে কাজ চালাবেন সেই পেজের লেখাই প্রোভাইডারের কাছে যায় — পেজে ইমেইল/চ্যাট/ব্যক্তিগত লেখা থাকলে তা পেজের লেখা হিসেবেই যেতে পারে। ডেটা বিক্রি করা হয় না এবং বিজ্ঞাপনের জন্য ব্যবহার করা হয় না।

## ৪. API key ও সেটিংস কোথায় থাকে

- আপনার API key (একটি বা bulk-এ বসানো অনেকগুলো), বেছে নেওয়া প্রোভাইডার/মডেল এবং অন্যান্য সেটিংস শুধু **আপনার ডিভাইসের ব্রাউজার লোকাল স্টোরেজে** (`storage.local`) সংরক্ষিত থাকে — ডেভেলপারের কোনো সার্ভারে নয়, sync-ও হয় না। Gemini Live-এর cooldown/cursor অবস্থাও `storage.local`-এই থাকে, শুধু key-র hash হিসেবে — কাঁচা key কখনো লগে/প্যানেলে দেখানো হয় না, শুধু সংখ্যা ও শেষ ৪ অক্ষর।
- API key শুধু প্রোভাইডারের API-তে অনুরোধ পাঠানোর সময় সেই প্রোভাইডারের কাছেই যায় (যাচাইয়ের জন্য)। ডেভেলপার বা তৃতীয় কোনো পক্ষের কাছে API key পাঠানো হয় না।
- এক্সটেনশন আনইনস্টল করলে বা ব্রাউজারের এক্সটেনশন ডেটা মুছে ফেললে এই তথ্যও মুছে যায়।
- সতর্কতা: যেকোনো API key-এর মতোই, এই key অন্য কারো সঙ্গে ভাগ করবেন না। key ফাঁস হয়েছে মনে হলে প্রোভাইডারের ড্যাশবোর্ড থেকে সঙ্গে সঙ্গে সেটি বাতিল (revoke/rotate) করুন।

## ৫. পাসওয়ার্ড, OTP ও কার্ডের তথ্য — সুরক্ষা ব্যবস্থা

সংবেদনশীল তথ্য যাতে মডেলের কাছে না যায়, সেজন্য এক্সটেনশনে নিচের সুরক্ষা রাখা হয়েছে:

1. **পাসওয়ার্ড ঘর পড়া হয় না:** `type="password"` ঘরের ভেতরের লেখা পেজ-টেক্সট সংগ্রহ থেকে বাদ দেওয়া হয় / ঢেকে (redact) দেওয়া হয়।
2. **OTP/যাচাই কোড:** একবার-ব্যবহারযোগ্য কোডের ঘর (যেমন `autocomplete="one-time-code"` বা OTP নামের ঘর) শনাক্ত হলে তার মান পাঠানো হয় না।
3. **কার্ডের তথ্য:** কার্ড নম্বর, CVV/CVC, মেয়াদ (expiry) জাতীয় ঘরের মান সংগ্রহ ও প্রেরণ থেকে বাদ/ঢেকে দেওয়া হয়।
4. **অনুমতির গেট (confirmation gate):** সাধারণ নীতিতে (শুধু ট্যাব বন্ধে অনুমতি, বাকি সব অটো) ট্যাব বন্ধের আগে এক্সটেনশন আপনার স্পষ্ট অনুমতি চাইবে; ক্লিক/সাবমিট/navigate/নতুন ট্যাবে বারবার জিজ্ঞেস করবে না। সেটিংসে কড়া নীতি (শুধু ডিলিটে / শুধু ডিলিট ও পেমেন্টে / সব ঝুঁকিপূর্ণ কাজে অনুমতি) বেছে নিলে পেমেন্ট/মোছা জাতীয় কাজেও আগে অনুমতি চাইবে। পাসওয়ার্ড/OTP/কার্ড/PIN-এর ঘরে কোনো নীতিতেই লেখা হয় না।
5. **লগইন নিজে করুন:** লগইন, OTP দেওয়া ও পেমেন্টের ধাপগুলো আপনি নিজে হাতে সম্পন্ন করবেন — এক্সটেনশনকে পাসওয়ার্ড/OTP/কার্ড নম্বর দেবেন না, চ্যাট/নির্দেশের মধ্যেও লিখবেন না।

> সীমাবদ্ধতা (সৎভাবে বলা হচ্ছে): এই সুরক্ষা heuristic — ঘরের type/autocomplete/name/id/placeholder/লেবেল/ফর্ম শনাক্ত করার ওপর নির্ভর করে। কোনো ওয়েবসাইট অস্বাভাবিকভাবে ঘর তৈরি করলে শনাক্তকরণ ব্যর্থ হতে পারে। নিশ্চিতকরণ কার্ডও চেনা বোতাম/ফর্মের তালিকার ওপর নির্ভর করে। তাই ব্যাংকিং/পেমেন্ট পেজে এক্সটেনশন চালানোর আগে নিজে যাচাই করুন, এবং সন্দেহ হলে সেই পেজে কাজ চালাবেন না। কোনো iframe-এর ভেতরের লেখা পড়া হয় না (`all_frames: false`)।
>
> পাসওয়ার্ড/OTP/কার্ডের ধাপে এজেন্ট থামে; আপনি নিজে শেষ করে "আবার শুরু" চাপলে বাকি কাজ এগোয়, কিন্তু গোপন ঘরে এজেন্ট তবু লেখে না।

## ৬. আমরা যা করি না

- পেয়ারিং না করলে ডেভেলপারের সার্ভারে কোনো ডেটা পাঠানো হয় না; ঐচ্ছিকভাবে পেয়ারিং কোড দিলে শুধু `x-nexus-pairing` হেডারে `https://website-builder-agent-1vp3.onrender.com`-এ যুক্ত হয়।
- ট্র্যাকিং, অ্যানালিটিক্স বা বিজ্ঞাপনের SDK ব্যবহার করা হয় না।
- আপনার ব্রাউজিং ইতিহাস (history), বুকমার্ক, কুকি বা সংরক্ষিত পাসওয়ার্ড পড়া/পাঠানো হয় না। (কাজের জন্য শুধু নির্দিষ্ট ট্যাবের বর্তমান পেজের দৃশ্যমান অংশ ব্যবহার হয়; খোলা ট্যাবের তালিকা শুধু লোকালে ট্যাব বাছতে ব্যবহৃত হয়।)
- ডেটা কারো কাছে বিক্রি বা ভাড়া দেওয়া হয় না।

## ৭. আপনার নিয়ন্ত্রণ

- কোন প্রোভাইডার/মডেল ব্যবহার হবে, তা আপনি সেটিংস থেকে যেকোনো সময় বদলাতে পারেন।
- কাজ চালানো সম্পূর্ণ আপনার হাতে — আপনি না চালালে কোনো পেজের ডেটা কোথাও পাঠানো হয় না।
- সেটিংস থেকে API key মুছে ফেলতে পারেন; এক্সটেনশন আনইনস্টল করলে সব লোকাল ডেটা মুছে যায়।
- ভয়েস পুরোপুরি ঐচ্ছিক: মাইক/Live বোতামে চাপ না দিলে মাইক চালু হয় না; ব্রাউজারের site settings থেকে মাইকের অনুমতি যেকোনো সময় বন্ধ করে দিতে পারেন, তখন লিখে নির্দেশ দিলেই চলবে।
- প্রোভাইডারের কাছে ইতিমধ্যে পাঠানো ডেটা মুছতে চাইলে সেই প্রোভাইডারের নীতি/ড্যাশবোর্ড অনুসরণ করুন — ডেভেলপারের কাছে সেই ডেটার কোনো কপি নেই, তাই ডেভেলপার তা মুছতেও পারবেন না।

## ৮. শিশুদের গোপনীয়তা

এই এক্সটেনশন শিশুদের জন্য তৈরি নয় এবং জেনেশুনে শিশুদের তথ্য সংগ্রহ করা হয় না।

## ৯. নীতির পরিবর্তন

এই নীতি বদলালে হালনাগাদ সংস্করণ এই পেজেই প্রকাশ করা হবে এবং "সর্বশেষ হালনাগাদ" তারিখ বদলে দেওয়া হবে। বড় পরিবর্তনের ক্ষেত্রে এক্সটেনশনের রিলিজ নোটে তা জানানো হবে।

## ১০. যোগাযোগ

এই নীতি সম্পর্কে প্রশ্ন থাকলে যোগাযোগ করুন: https://github.com/faridahmed6682-bussiness/desktop-agent-extension/issues (ডেভেলপার: faridahmed6682-bussiness)

---

### English summary (for AMO listing)

This extension sends the text and element labels of the pinned tab's page (including below-fold element labels), select options, iframe titles/src (query/fragment stripped, never iframe contents), non-secret field values, link hrefs (query/fragment stripped), the page URL (query/fragment stripped)/title, your instruction, and the step history including typed text, **only to the AI model provider you choose**, and only when you run a task. The captured/activated tab record persists in browser session/local storage on the device only. No telemetry. Your API key is stored in your browser's local storage and is sent only to that chosen provider (Authorization header, HTTPS enforced); it is never sent to a developer server; the only developer server involved at all is the optional pairing/scan server described below, and no data is sold. The open-tab list (`tabs.query`) is read locally only to pick the pinned tab and never leaves the device. No tracking or ads. Password, OTP, and payment-card field values are redacted/excluded by heuristic detection, and by default only closing a tab requires your explicit confirmation (stricter delete/payment or ask-on-everything policies are selectable in Settings), and secret fields are never filled. **Voice:** the microphone only turns on when you tap the panel mic, **Gemini Live**, or the mini overlay mic, after the browser's microphone permission. With Gemini Live, your microphone audio streams from your browser to Google's Gemini Live service over a WebSocket (`wss://generativelanguage.googleapis.com`, `BidiGenerateContent`, 16 kHz PCM), together with your saved Gemini API key (sent only to Google, never logged or shown) and the chosen Live model name; Google returns spoken audio and a transcript of your speech. The extension stores no recording, but audio that reaches Google is governed by Google's policies. With the ordinary Web Speech voice (`bn-BD`, panel/mini mic), recognition is the browser's own `SpeechRecognition`: depending on the browser, microphone audio may be sent to the browser vendor's speech service (e.g. Google's in Chrome/Chromium; Firefox support is limited); the extension receives only the transcript, which becomes your instruction and, when a task runs, is sent to your chosen provider like a typed instruction. API keys (single or bulk) live only in `storage.local` on your device. Declared data collection (AMO), as currently in the manifest: `websiteContent`, `browsingActivity`, `websiteActivity`, `searchTerms`, `authenticationInfo`, `personallyIdentifyingInfo` (required), plus `personalCommunications` (**optional**, voice only). Apart from the shop flows below, data is transmitted solely to your chosen provider to perform the task you requested. A runtime gate enforces the optional voice category: before the panel mic, Gemini Live, or the mini-overlay mic starts, the extension checks `permissions.getAll()` and requests the optional categories if needed; if consent is missing or cannot be verified, voice does not start (fail-closed) and typing still works. You can revoke the optional voice consent any time in `about:addons` → Permissions and data.

> **Computer-shop flows (desktop):** customer profiles (name, parents' names, date of birth, NID/birth-registration number, phone, email, address, district/upazila, gender, religion, occupation) are saved only in this computer's `storage.local` after the customer's consent tick; with a shop PIN they are AES-GCM encrypted at rest, auto-lock after 5 idle minutes, and expire 30 days after saving (without a PIN they remain plaintext — setting a PIN is recommended; a forgotten PIN cannot recover encrypted profiles). Form-fill puts profile data only into the open application site's form after the operator confirms that site and customer; submitting sends it to that site under its own policy. On a shop-filled, reload-prefilled, or otherwise personal-data page, field values, select choices, the page-text excerpt/outline, and vision screenshots are blocked from the model (heuristic detection; only a hash of the page origin+path is kept for 24 hours so the block survives reload — never customer values). Phone scan: the photographed document passes through the developer's server (`https://website-builder-agent-1vp3.onrender.com`) to this computer, a delete request for the server copy is sent right after download, OCR runs locally, and nothing is filled before operator review; a server/network failure can delay deletion. Photos: passport/resize/local cleanup never leave the computer and re-encode via canvas (EXIF/metadata not carried over); external AI photo sites receive the photo only after per-run customer consent with the site list shown, under those sites' own policies — use local cleanup for NID/passport photos.
>
> **ঐচ্ছিক সার্ভার লগইন (`x-nexus-pairing`):** সেটিংসে ৬ অঙ্কের পেয়ারিং কোড বসালে এক্সটেনশন `/api/auth/pair` থেকে `pairingId` নিয়ে শুধু `https://website-builder-agent-1vp3.onrender.com`-এ `x-nexus-pairing` হেডারসহ যুক্ত হয় (Bearer নয়); ফ্রি লেন ও কোডিং/ওয়েবসাইট মোডে নির্দেশ/পেজ-স্ন্যাপশট তখন ওই সার্ভারে যায়। পেয়ারিং না করলে ডেটা শুধু আপনার বেছে নেওয়া প্রোভাইডারে যায়। আপনার নিজের API চাবি কখনো ওই সার্ভারে পাঠানো হয় না।
>
> **ঐচ্ছিক GitHub সরাসরি সংযোগ:** কোডিং ট্যাবে নিজে Device Flow (public `client_id`, কোনো `client_secret` নেই) বা fine-grained token দিলে এক্সটেনশন শুধু `https://github.com` ও `https://api.github.com`-এর সীমিত (allowlisted) API-তে যুক্ত হয় — রেপো/ফাইল পড়া, diff অনুমোদনের পর ব্রাঞ্চে কমিট, PR তৈরি এবং Actions ব্যর্থ লগ পড়ে (secret বাদ দিয়ে) সমাধান দেখানো। টোকেন শুধু `storage.local`-এ থাকে, UI-তে mask করে দেখানো হয়, লগে নয়; Actions লগ redirect-এ `Authorization` হেডার পাঠানো হয় না। লোকাল কোড এডিটর, ফাইল ট্রি, diff অনুমোদন ও চেকপয়েন্ট/Undo পুরোপুরি ডিভাইসে চলে (কোনো CDN বা `eval` নেই)। ডিফল্ট অনুমতি নীতি **tab_close_only** (শুধু ট্যাব বন্ধে অনুমতি, বাকি সব অটো)।

> **Optional server login (`x-nexus-pairing`):** entering a 6-digit pairing code in Settings redeems a `pairingId` via `/api/auth/pair` and connects only to `https://website-builder-agent-1vp3.onrender.com` using the `x-nexus-pairing` header (not `Bearer`). Your own API keys are never sent to that server.
>
> **Optional direct GitHub integration:** only when you sign in via GitHub Device Flow (public `client_id`, no `client_secret`) or a fine-grained token, the background script talks strictly to `https://github.com` and allowlisted `https://api.github.com` endpoints to list repos/branches/files, commit after explicit diff approval, create PRs, and fetch redacted Actions failure logs (redirect requests strip the `Authorization` header). Tokens live only in `storage.local`, masked in UI, never logged. The local CodeMirror-style editor, file tree, diff viewer, and checkpoint/undo store run completely on-device with no CDN and no `eval`. Default confirmation policy is **tab_close_only** (only closing a tab asks; everything else runs without repeated prompts, and new tabs open freely).
