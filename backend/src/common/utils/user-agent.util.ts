
export interface UserAgentInfo {
    browser: string;
    os: string;
    deviceType: 'Desktop' | 'Mobile' | 'Tablet' | 'Bot';
}

export function parseUserAgent(userAgent: string): UserAgentInfo {
    if (!userAgent || typeof userAgent !== 'string') {
        return { browser: 'Unknown', os: 'Unknown', deviceType: 'Desktop' };
    }

    const ua = userAgent.toLowerCase();

    // Device Type
    let deviceType: 'Desktop' | 'Mobile' | 'Tablet' | 'Bot' = 'Desktop';
    if (/(bot|crawler|spider|slurp|headlesschrome|lighthouse|pingdom|uptime)/i.test(ua)) {
        deviceType = 'Bot';
    } else if (/(tablet|ipad|playbook|silk)|(android(?!.*mobi))/i.test(ua)) {
        deviceType = 'Tablet';
    } else if (/(mobile|iphone|ipod|android|blackberry|iemobile|kindle|silk-accelerated|(hpw|web)os|opera m(obi|ini))/i.test(ua)) {
        deviceType = 'Mobile';
    }

    // Browser (order matters: Edge/Opera/Brave/Samsung/etc. include "Chrome" & "Safari")
    let browser = 'Unknown';
    if (/edg(a|ios)?\//.test(ua) || ua.includes('edge/')) {
        browser = 'Edge';
    } else if (ua.includes('opr/') || ua.includes('opera')) {
        browser = 'Opera';
    } else if (ua.includes('samsungbrowser')) {
        browser = 'Samsung Internet';
    } else if (ua.includes('ucbrowser')) {
        browser = 'UC Browser';
    } else if (ua.includes('vivaldi')) {
        browser = 'Vivaldi';
    } else if (ua.includes('brave')) {
        browser = 'Brave';
    } else if (ua.includes('duckduckgo')) {
        browser = 'DuckDuckGo';
    } else if (ua.includes('firefox') || ua.includes('fxios')) {
        browser = 'Firefox';
    } else if (ua.includes('trident') || ua.includes('msie')) {
        browser = 'Internet Explorer';
    } else if (ua.includes('crios') || ua.includes('chrome')) {
        browser = 'Chrome';
    } else if (ua.includes('safari')) {
        browser = 'Safari';
    } else if (deviceType === 'Bot') {
        browser = 'Bot';
    }

    // OS (order matters: Android UA includes "Linux"; iOS UA includes "like Mac OS X")
    let os = 'Unknown';
    if (ua.includes('android')) {
        os = 'Android';
    } else if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ipod') || ua.includes('cpu os') || ua.includes('ios')) {
        os = 'iOS';
    } else if (ua.includes('cros')) {
        os = 'ChromeOS';
    } else if (ua.includes('windows') || ua.includes('win32') || ua.includes('win64')) {
        os = 'Windows';
    } else if (ua.includes('mac os x') || ua.includes('macintosh') || ua.includes('darwin')) {
        os = 'MacOS';
    } else if (ua.includes('linux') || ua.includes('x11')) {
        os = 'Linux';
    }

    return { browser, os, deviceType };
}
