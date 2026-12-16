// A tiny WKWebView host for the motion harness.
//
// WKWebView has no JavaScript API that can host it the way Playwright hosts
// Chromium, so this is the smallest program that can: it loads a URL, runs
// the measurement script in the page, and writes the result to a file.
//
// Usage: motion-webkit-host <url> <outfile> <statejson> <stubjs>

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface Runner : NSObject <WKNavigationDelegate>
@property WKWebView *web;
@property NSString *outPath;
@end

@implementation Runner

- (instancetype)initWithOut:(NSString *)out stateFile:(NSString *)stateFile stubFile:(NSString *)stubFile {
    self = [super init];
    _outPath = out;
    NSString *stateJson = [NSString stringWithContentsOfFile:stateFile encoding:NSUTF8StringEncoding error:nil];
    NSString *stubSrc = [NSString stringWithContentsOfFile:stubFile encoding:NSUTF8StringEncoding error:nil];
    NSString *stub = [NSString stringWithFormat:@"window.__STATE__=%@;\n%@", stateJson, stubSrc];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    WKUserContentController *uc = [[WKUserContentController alloc] init];
    [uc addUserScript:[[WKUserScript alloc] initWithSource:stub
                                             injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                          forMainFrameOnly:YES]];
    cfg.userContentController = uc;
    _web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 1280, 800) configuration:cfg];
    _web.navigationDelegate = self;
    return self;
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [self collect];
    });
}

- (void)collect {
    /* evaluateJavaScript cannot await a promise on this SDK, so the
       measurement parks its result on window and we read it back. */
    [self.web evaluateJavaScript:
        @"window.__RESULT__='running';"
        @"window.__MEASURE__().then(function(r){window.__RESULT__=JSON.stringify(r);},"
        @"function(e){window.__RESULT__=JSON.stringify({error:String(e)});});null"
                     completionHandler:^(id r, NSError *e) {}];

    __weak Runner *self_ = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [self_.web evaluateJavaScript:@"window.__RESULT__" completionHandler:^(id result, NSError *error) {
            NSString *text;
            if ([result isKindOfClass:[NSString class]]) {
                text = (NSString *)result;
            } else {
                text = [NSString stringWithFormat:@"{\"error\":\"%@\"}", error.localizedDescription ?: @"unknown"];
            }
            [text writeToFile:self_.outPath atomically:YES encoding:NSUTF8StringEncoding error:nil];
            fprintf(stdout, "%s\n", text.UTF8String);
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
                exit(0);
            });
        }];
    });
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc < 5) {
            fprintf(stderr, "usage: motion-webkit-host <url> <outfile> <statejson> <stubjs>\n");
            return 2;
        }
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        Runner *runner = [[Runner alloc] initWithOut:@(argv[2]) stateFile:@(argv[3]) stubFile:@(argv[4])];
        NSWindow *win = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1280, 800)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
            backing:NSBackingStoreBuffered defer:NO];
        win.contentView = runner.web;
        [win center];
        [win makeKeyAndOrderFront:nil];
        [app activateIgnoringOtherApps:YES];
        [runner.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@(argv[1])]]];
        [app run];
    }
    return 0;
}
