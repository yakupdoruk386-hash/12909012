interface CloudFlareRequestContext {
  request: Request;
  env: any;
  params: {
    path: string[];
  };
  waitUntil: (promise: Promise<any>) => void;
}

export async function onRequest(context: CloudFlareRequestContext): Promise<Response> {
  const { request, params } = context;

  const parsedUrl: URL = new URL(request.url);
  const pathSegments = params.path || [];
  const reconstructedPath = pathSegments.join('/');
  const search: string = parsedUrl.search;
  const targetPath: string = reconstructedPath + search;

  try {
    // >>> Referrer kontrolü kaldırıldı <<<

    // Sadece .jpg uzantısına izin ver
    if (!reconstructedPath.toLowerCase().endsWith('.jpg')) {
      return new Response("Not Found", {
        status: 404,
        statusText: "Not Found",
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": "no-cache"
        }
      });
    }

    // Cache API kullanarak önce cache'e bak
    const cacheKey = new Request(request.url, { method: 'GET' });
    const cache = (caches as any).default;

    // Cache'den kontrol et
    let cachedResponse = await cache.match(cacheKey);

    // Cache'de varsa ve stale değilse, direkt döndür
    if (cachedResponse) {
      const cacheAge = getCacheAge(cachedResponse);
      const headers = new Headers(cachedResponse.headers);
      headers.set("X-Cache", "HIT");
      headers.set("X-Cache-Age", cacheAge.toString());
      headers.set("Age", cacheAge.toString());

      return new Response(cachedResponse.body, {
        status: cachedResponse.status,
        statusText: cachedResponse.statusText,
        headers: headers
      });
    }

    // CDN Proxy - Sadece JPG dosyalarını destekler
    const targetUrl = `https://imageproxydshcdn237.global.ssl.fastly.net/${targetPath}`;

    // Origin request header'larını optimize et
    const originHeaders = new Headers();
    originHeaders.set("User-Agent", "CloudflareCDN/1.0");
    originHeaders.set("Accept", "image/jpeg,image/*;q=0.8");
    originHeaders.set("Accept-Encoding", "gzip, deflate, br");
    originHeaders.set("Connection", "keep-alive");

    // Cache kontrolü için
    const ifNoneMatch = request.headers.get("If-None-Match");
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifNoneMatch) originHeaders.set("If-None-Match", ifNoneMatch);
    if (ifModifiedSince) originHeaders.set("If-Modified-Since", ifModifiedSince);

    // Origin'e istek yap (timeout ile)
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000); // 15 saniye timeout

    try {
      // Cloudflare'in kendi cache'ini kullan (cf parametresi)
      const response: Response = await fetch(targetUrl, {
        method: request.method,
        headers: originHeaders,
        signal: controller.signal,
        cf: {
          cacheTtl: 3600, // 24 saat Cloudflare CDN cache
          cacheEverything: true, // Tüm content'i cache'le
          polish: 'lossy',      // Pro plan özelliği
          mirage: true,         // Pro plan özelliği
        }
      } as RequestInit);

      clearTimeout(timeoutId);

      // Yeni header'ları oluştur
      const newHeaders: Headers = new Headers();
      const copyHeaders = [
        'Content-Type',
        'Content-Length',
        'Content-Encoding',
        'Content-Range',
        'Accept-Ranges',
        'Cache-Control',
        'CF-Cache-Status',
        'Transfer-Encoding',
        'Vary',
        'ETag',
        'Last-Modified'
      ];

      // Origin'den gelen header'ları kopyala
      copyHeaders.forEach((header) => {
        const value = response.headers.get(header);
        if (value) newHeaders.set(header, value);
      });

      // CORS header'ları
      newHeaders.set("Access-Control-Allow-Origin", "*");
      newHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      newHeaders.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
      newHeaders.set("Access-Control-Expose-Headers", "Content-Length, Content-Type, ETag, Last-Modified");

      // Cache ayarları
      if (!newHeaders.has("Cache-Control")) {
        newHeaders.set(
          "Cache-Control",
          "public, max-age=3600, s-maxage=3601, stale-while-revalidate=3602, stale-if-error=3603, immutable"
        );
      }

      // Performans ve güvenlik header'ları
      newHeaders.set("X-Content-Type-Options", "nosniff");
      newHeaders.set("Connection", "keep-alive");
      newHeaders.set("Keep-Alive", "timeout=60, max=1000");
      newHeaders.set("Timing-Allow-Origin", "*");

      // Compression hint
      if (!newHeaders.has("Content-Encoding")) {
        newHeaders.set("Accept-Ranges", "bytes");
      }

      // CF Cache durumunu koru
      const cacheStatus = response.headers.get("CF-Cache-Status");
      if (cacheStatus) {
        newHeaders.set("CF-Cache-Status", cacheStatus);
      }

      // CDN tracking ve performans metrikleri
      newHeaders.set("X-CDN-Ray", "CDN-" + generateRandomId());
      newHeaders.set("X-Cache", "MISS");
      newHeaders.set("Server", "CloudflareCDN");

      // Cache date ekle (cache age hesaplamak için)
      newHeaders.set("X-Cache-Date", new Date().toISOString());

      const finalResponse = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders
      });

      // Başarılı response'ları Cache API'ye kaydet
      if (response.status === 200) {
        context.waitUntil(cache.put(cacheKey, finalResponse.clone()));
      }

      return finalResponse;

    } catch (fetchError: any) {
      clearTimeout(timeoutId);

      // Timeout hatası - Eğer stale cache varsa onu kullan
      if (fetchError.name === 'AbortError') {
        console.error('Origin timeout:', targetUrl);

        if (cachedResponse) {
          const headers = new Headers(cachedResponse.headers);
          headers.set("X-Cache", "STALE");
          headers.set("Warning", "110 - Response is Stale");

          return new Response(cachedResponse.body, {
            status: cachedResponse.status,
            statusText: cachedResponse.statusText,
            headers: headers
          });
        }

        return new Response("Gateway Timeout", {
          status: 504,
          statusText: "Gateway Timeout",
          headers: {
            "Content-Type": "text/plain",
            "Cache-Control": "no-cache",
            "Retry-After": "30"
          }
        });
      }
      throw fetchError; // Diğer hatalar üst catch'e
    }

  } catch (error: any) {
    console.error('CDN Proxy Error:', error);
    return new Response("Service Temporarily Unavailable", {
      status: 503,
      statusText: "Service Unavailable",
      headers: {
        "Content-Type": "text/plain",
        "Cache-Control": "no-cache",
        "Retry-After": "60"
      }
    });
  }
}

// Cache yaşını hesapla
function getCacheAge(response: Response): number {
  const cacheDateStr = response.headers.get("X-Cache-Date");
  if (!cacheDateStr) return 0;

  try {
    const cacheDate = new Date(cacheDateStr);
    const now = new Date();
    return Math.floor((now.getTime() - cacheDate.getTime()) / 1000);
  } catch {
    return 0;
  }
}

function generateRandomId(): string {
  return Math.random().toString(36).substring(2, 15) +
         Math.random().toString(36).substring(2, 15);
}

export async function onRequestOptions(): Promise<Response> {
  return new Response(null, {
    status: 200,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "3600"
    }
  });
}
