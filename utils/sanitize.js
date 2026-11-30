/**
 * 安全 DOM 与 URL 清洗工具 (XSS 防护)
 * 在向 chrome-extension:// 特权页写入 innerHTML 或 href 前，统一转义 HTML 实体并校验协议。
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.SafeDom = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function escapeHtml(val) {
        if (val === null || val === undefined) return '';
        return String(val)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function sanitizeHttpUrl(rawUrl, fallback = '#') {
        if (!rawUrl || typeof rawUrl !== 'string') return fallback;
        try {
            const parsed = new URL(rawUrl.trim());
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                return parsed.href;
            }
        } catch (e) {}
        return fallback;
    }

    function formatSafeTextWithBreaks(val, fallback = '-') {
        if (val === null || val === undefined || val === '') return fallback;
        return escapeHtml(val).replace(/\\n|\r?\n/g, '<br>');
    }

    function formatSafeMarkdown(text) {
        if (!text) return '';
        return escapeHtml(text)
            .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
            .replace(/`([^`]+)`/g, '<code>$1</code>')
            .replace(/\r?\n/g, '<br>');
    }

    return {
        escapeHtml,
        sanitizeHttpUrl,
        formatSafeTextWithBreaks,
        formatSafeMarkdown
    };
});
