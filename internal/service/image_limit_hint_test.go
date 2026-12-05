package service

import "testing"

func TestImageLimitHint(t *testing.T) {
	for _, test := range []struct {
		text string
		want bool
	}{
		{"You've reached the image generation limit for today.", true},
		{"Too many requests, please try again later.", true},
		{"insufficient_quota", true},
		{"你的图片生成额度已用完", true},
		{"Sure! Here is your image.", false},
		{"I can't generate that image because it may involve a real person's likeness.", false},
		{"", false},
	} {
		if got := imageLimitHint(test.text); got != test.want {
			t.Errorf("imageLimitHint(%q) = %v, want %v", test.text, got, test.want)
		}
	}
}
